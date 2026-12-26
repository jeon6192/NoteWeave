use super::*;
use std::time::Instant;
use std::sync::atomic::{AtomicU64, Ordering};

static TEMP_ID: AtomicU64 = AtomicU64::new(1);
static ENV_LOCK: Mutex<()> = Mutex::new(());

struct Sandbox(PathBuf);
impl Sandbox {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!(
            "noteweave-files-{}-{}",
            std::process::id(),
            TEMP_ID.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&p).unwrap();
        Self(p)
    }
    fn state(&self, bytes: &[u8]) -> FileStore {
        fs::write(self.0.join("sample.txt"), bytes).unwrap();
        FileStore::new(self.0.clone()).unwrap()
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn read_all(s: &FileStore) -> Result<(String, OpenMeta), AppError> {
    let begin = s.begin_open("sample.txt")?;
    let mut text = String::new();
    loop {
        let part = s.pull_read(&begin.read_id)?;
        text.push_str(&part.text);
        if part.done {
            return Ok((text, part.metadata.unwrap()));
        }
    }
}
fn request(id: &str, meta: &OpenMeta, version: u64, text: &str) -> SaveRequest {
    SaveRequest {
        request_id: id.into(),
        document_id: meta.document_id.clone(),
        edit_session_id: "session-a".into(),
        buffer_version: version,
        expected_revision: meta.revision.clone(),
        expected_utf16_length: text.encode_utf16().count() as u64,
    }
}
fn upload(s: &FileStore, req: SaveRequest, text: &str) {
    let id = req.request_id.clone();
    s.begin_save(req).unwrap();
    let mut offset = 0;
    let mut sequence = 0;
    while offset < text.len() {
        let mut end = (offset + CHUNK_BYTES).min(text.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        s.push_save(&id, sequence, &text[offset..end]).unwrap();
        offset = end;
        sequence += 1;
    }
}

// BOM/혼합 EOL/마지막 개행을 변형하거나 UTF-8 경계를 자르면 실패한다.
#[test]
fn strict_stream_keeps_bytes_and_only_final_metadata() {
    let _env_guard = ENV_LOCK.lock().unwrap();
    let dir = Sandbox::new();
    let text = format!("{}한글😀\r\nZ\n끝", "a".repeat(CHUNK_BYTES - 5));
    let raw = format!("\u{feff}{text}");
    let s = dir.state(raw.as_bytes());
    let begin = s.begin_open("sample.txt").unwrap();
    assert!(begin.bom);
    let first = s.pull_read(&begin.read_id).unwrap();
    assert!(!first.done && first.metadata.is_none());
    assert!(!first.text.starts_with('\u{feff}'));
    let (body, meta) = read_all(&s).unwrap();
    assert_eq!(body, text);
    assert!(meta.bom);
    assert_eq!(meta.bytes, raw.len() as u64);
    upload(&s, request("roundtrip", &meta, 1, &raw), &raw);
    let done = s.commit_save("roundtrip").unwrap();
    assert_eq!(done.saved_buffer_version, 1);
    assert_eq!(fs::read(dir.0.join("sample.txt")).unwrap(), raw.as_bytes());
}

#[test]
fn invalid_utf8_and_cancel_never_publish_clean() {
    let _env_guard = ENV_LOCK.lock().unwrap();
    let dir = Sandbox::new();
    let s = dir.state(b"A\xf0\x9f");
    assert_eq!(read_all(&s).unwrap_err().kind, "encoding");
    let id = s.begin_open("sample.txt").unwrap().read_id;
    s.cancel_open(&id).unwrap();
    assert_eq!(s.pull_read(&id).unwrap_err().kind, "cancelled");
}

#[test]
fn replacement_mid_read_is_conflict() {
    let _env_guard = ENV_LOCK.lock().unwrap();
    let dir = Sandbox::new();
    let s = dir.state(&vec![b'a'; CHUNK_BYTES + 4]);
    let begin = s.begin_open("sample.txt").unwrap();
    assert!(!s.pull_read(&begin.read_id).unwrap().done);
    fs::write(dir.0.join("replacement"), vec![b'b'; CHUNK_BYTES + 4]).unwrap();
    fs::rename(dir.0.join("replacement"), dir.0.join("sample.txt")).unwrap();
    let mut error = None;
    for _ in 0..3 {
        match s.pull_read(&begin.read_id) {
            Err(e) => {
                error = Some(e);
                break;
            }
            Ok(p) => assert!(!p.done),
        }
    }
    assert_eq!(error.unwrap().kind, "conflict");
}

#[test]
fn duplicate_sequence_and_request_are_idempotent() {
    let _env_guard = ENV_LOCK.lock().unwrap();
    let dir = Sandbox::new();
    let s = dir.state(b"base");
    let (_, meta) = read_all(&s).unwrap();
    let req = request("same", &meta, 1, "한글😀\r\n");
    upload(&s, req.clone(), "한글😀\r\n");
    s.push_save("same", 0, "한글😀\r\n").unwrap();
    assert_eq!(
        s.push_save("same", 0, "other").unwrap_err().kind,
        "protocol"
    );
    assert_eq!(s.push_save("same", 2, "gap").unwrap_err().kind, "protocol");
    assert_eq!(s.begin_save(req.clone()).unwrap().next_sequence, 1);
    let done = s.commit_save("same").unwrap();
    assert_eq!(s.commit_save("same").unwrap(), done);
    assert_eq!(s.begin_save(req).unwrap().completed.unwrap(), done);
    assert_eq!(
        fs::read(dir.0.join("sample.txt")).unwrap(),
        "한글😀\r\n".as_bytes()
    );
}

#[test]
fn missing_chunk_bom_and_external_conflict_preserve_original_and_stage() {
    let _env_guard = ENV_LOCK.lock().unwrap();
    let dir = Sandbox::new();
    let s = dir.state(b"\xef\xbb\xbfbase");
    let (_, meta) = read_all(&s).unwrap();
    upload(&s, request("short", &meta, 1, "\u{feff}long"), "\u{feff}x");
    assert_eq!(s.commit_save("short").unwrap_err().kind, "protocol");
    upload(&s, request("bom", &meta, 1, "no-bom"), "no-bom");
    assert_eq!(s.commit_save("bom").unwrap_err().kind, "protocol");
    upload(
        &s,
        request("conflict", &meta, 2, "\u{feff}new"),
        "\u{feff}new",
    );
    fs::write(dir.0.join("sample.txt"), b"external").unwrap();
    assert_eq!(s.commit_save("conflict").unwrap_err().kind, "conflict");
    assert_eq!(fs::read(dir.0.join("sample.txt")).unwrap(), b"external");
    assert!(fs::read_dir(dir.0.join(".noteweave-staging")).unwrap().count() >= 3);
}

#[test]
fn scope_rejects_traversal_symlink_escape_and_hardlinks() {
    let _env_guard = ENV_LOCK.lock().unwrap();
    use std::os::unix::fs::symlink;
    let dir = Sandbox::new();
    let outside = Sandbox::new();
    fs::write(outside.0.join("private.txt"), b"outside").unwrap();
    symlink(outside.0.join("private.txt"), dir.0.join("escape.txt")).unwrap();
    fs::write(dir.0.join("base.txt"), b"base").unwrap();
    fs::hard_link(dir.0.join("base.txt"), dir.0.join("alias.txt")).unwrap();
    let s = FileStore::new(dir.0.clone()).unwrap();
    assert_eq!(s.begin_open("../private.txt").unwrap_err().kind, "scope");
    assert_eq!(s.begin_open("escape.txt").unwrap_err().kind, "scope");
    assert_eq!(s.begin_open("alias.txt").unwrap_err().kind, "scope");
    assert_eq!(fs::read(outside.0.join("private.txt")).unwrap(), b"outside");
}

#[test]
fn staging_tamper_cannot_change_uploaded_snapshot() {
    let _env_guard = ENV_LOCK.lock().unwrap();
    let dir = Sandbox::new();
    let s = dir.state(b"base");
    let (_, meta) = read_all(&s).unwrap();
    upload(&s, request("tamper", &meta, 1, "safe"), "safe");
    let stage = s
        .save_handle("tamper")
        .unwrap()
        .lock()
        .unwrap()
        .staging
        .clone();
    fs::write(stage, b"evil").unwrap();
    assert!(s.commit_save("tamper").is_err());
    assert_eq!(fs::read(dir.0.join("sample.txt")).unwrap(), b"base");
}

#[test]
fn empty_roundtrip_cancel_and_readonly_preserve_staging() {
    use std::os::unix::fs::PermissionsExt;
    let _env_guard = ENV_LOCK.lock().unwrap();
    let dir = Sandbox::new();
    let s = dir.state(b"");
    let (body, meta) = read_all(&s).unwrap();
    assert!(body.is_empty() && !meta.bom && meta.bytes == 0);
    assert_eq!(s.fixtures().unwrap()[0].bytes, 0);
    upload(&s, request("empty", &meta, 1, ""), "");
    s.commit_save("empty").unwrap();
    let (_, meta) = read_all(&s).unwrap();
    upload(&s, request("cancel", &meta, 2, "recover"), "recover");
    s.cancel_save("cancel").unwrap();
    assert_eq!(s.commit_save("cancel").unwrap_err().kind, "cancelled");
    let handle = s.save_handle("cancel").unwrap();
    assert_eq!(
        fs::read(&handle.lock().unwrap().staging).unwrap(),
        b"recover"
    );
    upload(&s, request("readonly", &meta, 3, "no"), "no");
    fs::set_permissions(dir.0.join("sample.txt"), fs::Permissions::from_mode(0o444)).unwrap();
    let error = s.commit_save("readonly").unwrap_err();
    fs::set_permissions(dir.0.join("sample.txt"), fs::Permissions::from_mode(0o644)).unwrap();
    assert_eq!(error.kind, "io");
    assert!(error.message.contains("staging"));
    assert_eq!(fs::read(dir.0.join("sample.txt")).unwrap(), b"");
}

#[test]
fn distinct_sessions_compare_revision_and_internal_symlink_shares_version_gate() {
    use std::os::unix::fs::symlink;
    let _env_guard = ENV_LOCK.lock().unwrap();
    let dir = Sandbox::new();
    fs::write(dir.0.join("sample.txt"), b"base").unwrap();
    symlink(dir.0.join("sample.txt"), dir.0.join("alias.txt")).unwrap();
    let s = FileStore::new(dir.0.clone()).unwrap();
    let (_, meta) = read_all(&s).unwrap();
    upload(&s, request("one", &meta, 9, "one"), "one");
    let mut two = request("two", &meta, 1, "two");
    two.edit_session_id = "session-b".into();
    upload(&s, two, "two");
    s.commit_save("one").unwrap();
    assert_eq!(s.commit_save("two").unwrap_err().kind, "conflict");
    let (_, current) = read_all(&s).unwrap();
    let mut alias = request("alias", &current, 8, "old");
    alias.document_id = "alias.txt".into();
    // ack 이후에도 유지하는 watermark는 새 begin부터 오래된 버전을 거부해.
    assert_eq!(s.begin_save(alias).unwrap_err().kind, "stale");
    assert_eq!(fs::read(dir.0.join("alias.txt")).unwrap(), b"one");
}

#[test]
fn concurrent_duplicate_commit_only_publishes_once() {
    let _env_guard = ENV_LOCK.lock().unwrap();
    let dir = Sandbox::new();
    let control = Sandbox::new();
    let s = dir.state(b"base");
    let (_, meta) = read_all(&s).unwrap();
    upload(&s, request("duplicate", &meta, 1, "once"), "once");
    std::env::set_var("NOTEWEAVE_BARRIERS", &control.0);
    let a = s.clone();
    let first = std::thread::spawn(move || a.commit_save("duplicate"));
    let until = Instant::now() + Duration::from_secs(5);
    while !control.0.join("duplicate.waiting").exists() {
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(5));
    }
    let b = s.clone();
    let second = std::thread::spawn(move || b.commit_save("duplicate"));
    fs::write(control.0.join("duplicate.release"), b"release").unwrap();
    let one = first.join().unwrap();
    let two = second.join().unwrap();
    std::env::remove_var("NOTEWEAVE_BARRIERS");
    assert_eq!(one.unwrap(), two.unwrap());
    assert_eq!(fs::read(dir.0.join("sample.txt")).unwrap(), b"once");
    assert_eq!(fs::read_dir(dir.0.join(".noteweave-staging")).unwrap().count(), 2);
}

#[test]
fn barrier_timeout_keeps_original_and_uploaded_snapshot() {
    let _env_guard = ENV_LOCK.lock().unwrap();
    let dir = Sandbox::new();
    let control = Sandbox::new();
    let s = dir.state(b"base");
    let (_, meta) = read_all(&s).unwrap();
    upload(&s, request("timeout", &meta, 1, "recover"), "recover");
    std::env::set_var("NOTEWEAVE_BARRIERS", &control.0);
    let error = s.commit_save("timeout").unwrap_err();
    std::env::remove_var("NOTEWEAVE_BARRIERS");
    assert_eq!(error.kind, "io");
    assert!(error.message.contains("30초"));
    assert_eq!(fs::read(dir.0.join("sample.txt")).unwrap(), b"base");
    let handle = s.save_handle("timeout").unwrap();
    assert_eq!(
        fs::read(&handle.lock().unwrap().staging).unwrap(),
        b"recover"
    );
}

#[test]
fn actual_parent_permission_failure_preserves_original_snapshot_and_backup() {
    use std::os::unix::fs::PermissionsExt;
    let _env_guard = ENV_LOCK.lock().unwrap();
    let dir = Sandbox::new();
    let s = dir.state(b"base");
    let (_, meta) = read_all(&s).unwrap();
    upload(&s, request("permission", &meta, 1, "recover"), "recover");
    let permissions = fs::metadata(&dir.0).unwrap().permissions();
    fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o500)).unwrap();
    let result = s.commit_save("permission");
    fs::set_permissions(&dir.0, permissions).unwrap();
    let error = result.unwrap_err();
    assert_eq!(error.kind, "io");
    assert!(error.message.contains("os error 13"), "{error}");
    assert_eq!(fs::read(dir.0.join("sample.txt")).unwrap(), b"base");
    let handle = s.save_handle("permission").unwrap();
    let staging = handle.lock().unwrap().staging.clone();
    assert_eq!(fs::read(&staging).unwrap(), b"recover");
    assert_eq!(
        fs::read(staging.with_extension("original")).unwrap(),
        b"base"
    );
}

#[test]
fn cancel_waiting_commit_is_cancelled_and_never_replaces_original() {
    let _env_guard = ENV_LOCK.lock().unwrap();
    let dir = Sandbox::new();
    let control = Sandbox::new();
    let s = dir.state(b"base");
    let (_, meta) = read_all(&s).unwrap();
    upload(&s, request("cancel-wait", &meta, 1, "recover"), "recover");
    std::env::set_var("NOTEWEAVE_BARRIERS", &control.0);
    let worker = s.clone();
    let waiting = std::thread::spawn(move || worker.commit_save("cancel-wait"));
    let until = Instant::now() + Duration::from_secs(5);
    while !control.0.join("cancel-wait.waiting").exists() {
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(5));
    }
    s.cancel_save("cancel-wait").unwrap();
    let result = waiting.join().unwrap();
    std::env::remove_var("NOTEWEAVE_BARRIERS");
    assert_eq!(result.unwrap_err().kind, "cancelled");
    assert_eq!(fs::read(dir.0.join("sample.txt")).unwrap(), b"base");
}

#[test]
fn deterministic_barrier_rejects_v1_after_v2_and_failure_preserves_bytes() {
    let _env_guard = ENV_LOCK.lock().unwrap();
    let dir = Sandbox::new();
    let control = Sandbox::new();
    let s = dir.state(b"base");
    let (_, meta) = read_all(&s).unwrap();
    upload(&s, request("v1", &meta, 1, "old"), "old");
    upload(&s, request("v2", &meta, 2, "new"), "new");
    std::env::set_var("NOTEWEAVE_BARRIERS", &control.0);
    let old_state = s.clone();
    let old = std::thread::spawn(move || old_state.commit_save("v1"));
    let until = Instant::now() + Duration::from_secs(5);
    while !control.0.join("v1.waiting").exists() {
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(5));
    }
    fs::write(control.0.join("v2.release"), b"release").unwrap();
    let new = s.commit_save("v2").unwrap();
    fs::write(control.0.join("v1.release"), b"release").unwrap();
    assert_eq!(old.join().unwrap().unwrap_err().kind, "stale");
    std::env::remove_var("NOTEWEAVE_BARRIERS");
    assert_eq!(fs::read(dir.0.join("sample.txt")).unwrap(), b"new");
    let (_, current) = read_all(&s).unwrap();
    assert_eq!(new.revision, current.revision);
    upload(&s, request("fail", &current, 3, "failed"), "failed");
    std::env::set_var("NOTEWEAVE_FAIL_STAGE", "before_replace");
    let error = s.commit_save("fail").unwrap_err();
    std::env::remove_var("NOTEWEAVE_FAIL_STAGE");
    assert_eq!(error.kind, "io");
    assert!(error.message.contains("staging"));
    assert_eq!(fs::read(dir.0.join("sample.txt")).unwrap(), b"new");
    assert!(fs::read_dir(dir.0.join(".noteweave-staging"))
        .unwrap()
        .any(|x| fs::read(x.unwrap().path()).unwrap() == b"failed"));
}

const CRASH_ORIGINAL: &str = "원본\r\nbase\n";
const CRASH_SNAPSHOT: &str = "업로드 완료 😀\r\n복구 snapshot\n";
const CRASH_PREFIX: &str = "업로드 ";

// 부모가 별도 test binary의 이 필터만 실행한다. 기본 회귀의 통과 수에 넣지 않는다.
#[test]
#[ignore = "SIGKILL 부모 시험이 별도 프로세스로 호출하는 진입점"]
fn crash_child_entry() {
    let mode = std::env::var("NOTEWEAVE_CRASH_CHILD").unwrap();
    let root = PathBuf::from(std::env::var_os("NOTEWEAVE_CRASH_ROOT").unwrap());
    let control = PathBuf::from(std::env::var_os("NOTEWEAVE_BARRIERS").unwrap());
    let state = FileStore::new(root).unwrap();
    let (_, meta) = read_all(&state).unwrap();
    let req = request("crash-upload", &meta, 1, CRASH_SNAPSHOT);
    state.begin_save(req).unwrap();
    if mode == "complete" {
        state.push_save("crash-upload", 0, CRASH_SNAPSHOT).unwrap();
        eprintln!("crash child 업로드 완료, commit barrier 진입");
        state.commit_save("crash-upload").unwrap();
        panic!("부모 SIGKILL 전에 commit이 끝나면 시험 실패야");
    }
    assert_eq!(mode, "partial");
    state.push_save("crash-upload", 0, CRASH_PREFIX).unwrap();
    let mut ready = File::create(control.join("partial.uploading")).unwrap();
    ready
        .write_all(b"first chunk written; remaining chunks absent\n")
        .unwrap();
    ready.sync_all().unwrap();
    eprintln!("crash child 첫 chunk만 업로드, 나머지 입력 대기");
    let until = Instant::now() + Duration::from_secs(30);
    while Instant::now() < until {
        std::thread::sleep(Duration::from_millis(10));
    }
    panic!("자기 child가 제한 시간 안에 SIGKILL되지 않았어");
}

struct OwnChild(std::process::Child);
impl Drop for OwnChild {
    fn drop(&mut self) {
        // 이 시험에서 spawn한 handle만 다룬다. PID 검색이나 다른 프로세스 종료는 없다.
        if self.0.try_wait().ok().flatten().is_none() {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

fn crash_run(mode: &str) {
    use std::os::unix::process::ExitStatusExt;
    use std::process::{Command, Stdio};
    let _env_guard = ENV_LOCK.lock().unwrap();
    let root = Sandbox::new();
    let control = Sandbox::new();
    fs::write(root.0.join("sample.txt"), CRASH_ORIGINAL.as_bytes()).unwrap();
    let evidence = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target/crash-evidence")
        .join(format!("crash-{}-{mode}", std::process::id()));
    fs::create_dir_all(evidence.parent().unwrap()).unwrap();
    fs::create_dir(&evidence).unwrap();
    let log = File::create(evidence.join("child.log")).unwrap();
    let executable = std::env::current_exe().unwrap();
    let mut child = OwnChild(
        Command::new(&executable)
            .args([
                "--exact",
                "files::tests::crash_child_entry",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env("NOTEWEAVE_CRASH_CHILD", mode)
            .env("NOTEWEAVE_CRASH_ROOT", &root.0)
            .env("NOTEWEAVE_BARRIERS", &control.0)
            .env_remove("NOTEWEAVE_FAIL_STAGE")
            .stdout(Stdio::from(log.try_clone().unwrap()))
            .stderr(Stdio::from(log))
            .spawn()
            .unwrap(),
    );
    let pid = child.0.id();
    let marker = control.0.join(if mode == "complete" {
        "crash-upload.waiting"
    } else {
        "partial.uploading"
    });
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        assert!(
            child.0.try_wait().unwrap().is_none(),
            "child가 SIGKILL 전에 종료됐어; {}",
            evidence.display()
        );
        if fs::read(&marker).is_ok_and(|v| !v.is_empty()) {
            break;
        }
        assert!(
            Instant::now() < until,
            "child 준비 시간 초과; {}",
            evidence.display()
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(!control.0.join("crash-upload.release").exists());
    child.0.kill().unwrap();
    let status = child.0.wait().unwrap();
    assert_eq!(status.signal(), Some(9), "실제 SIGKILL이어야 해");

    // 자식의 결과 DTO/메모리를 쓰지 않고 부모가 bytes를 독립 읽는다.
    let original = fs::read(root.0.join("sample.txt")).unwrap();
    let stages: Vec<PathBuf> = fs::read_dir(root.0.join(".noteweave-staging"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "stage"))
        .collect();
    assert_eq!(stages.len(), 1);
    let snapshot = fs::read(&stages[0]).unwrap();
    fs::write(evidence.join("original-after-kill.bin"), &original).unwrap();
    fs::write(evidence.join("stage-after-kill.bin"), &snapshot).unwrap();
    let expected = if mode == "complete" {
        CRASH_SNAPSHOT
    } else {
        CRASH_PREFIX
    };
    let fresh = FileStore::new(root.0.clone()).unwrap();
    let (reopened, meta) = read_all(&fresh).unwrap();
    let replay_error = fresh.commit_save("crash-upload").unwrap_err();
    let fixtures = fresh.fixtures().unwrap();
    let digest = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
    let observed = serde_json::json!({
        "mode":mode,"parentPid":std::process::id(),"childPid":pid,"signal":status.signal(),
        "executable":executable,"marker":marker,"stage":stages[0],
        "originalSha256":digest(&original),"stageSha256":digest(&snapshot),
        "originalBytes":original.len(),"stageBytes":snapshot.len(),
        "expectedSnapshotBytes":CRASH_SNAPSHOT.len(),
        "expectedUtf16Length":CRASH_SNAPSHOT.encode_utf16().count(),
        "actualStageUtf16Length":std::str::from_utf8(&snapshot).unwrap().encode_utf16().count(),
        "stageEqualsCompleteSnapshot":snapshot==CRASH_SNAPSHOT.as_bytes(),
        "reopenedSha256":digest(reopened.as_bytes()),"reopenedRevision":meta.revision,
        "replayedCommitError":replay_error,"fixturesAfterRestart":fixtures,
        "scope":"프로세스 SIGKILL·새 FileStore; 제품 복구 UX/power-loss/disk-full 미검증"
    });
    fs::write(
        evidence.join("observations.json"),
        serde_json::to_vec_pretty(&observed).unwrap(),
    )
    .unwrap();
    eprintln!(
        "SIGKILL mode={mode} child={pid} raw={}",
        evidence.display()
    );
    assert_eq!(original, CRASH_ORIGINAL.as_bytes());
    assert_eq!(snapshot, expected.as_bytes());
    assert_eq!(reopened, CRASH_ORIGINAL);
    assert_eq!(replay_error.kind, "protocol");
    assert_eq!(fixtures.len(), 1);
    assert_eq!(fixtures[0].name, "sample.txt");
    if mode == "partial" {
        assert_ne!(snapshot, CRASH_SNAPSHOT.as_bytes());
        assert!(snapshot.len() < CRASH_SNAPSHOT.len());
    }
}

#[test]
fn crash_complete_upload_sigkill_preserves_snapshot_without_promotion() {
    crash_run("complete");
}

#[test]
fn crash_partial_upload_sigkill_is_not_a_complete_recovery() {
    crash_run("partial");
}

const SAMPLE_ORIGINAL: &str = "한글😀\n끝\n";
const SAMPLE_MARKER: &str = "-- TXT SAVE\n";
const SAMPLE_SNAPSHOT: &str = "-- TXT SAVE\n한글😀\n끝\n";

#[test]
fn replace_boundaries_preserve_recovery_and_failed_replay() {
    let _env_guard = ENV_LOCK.lock().unwrap();
    for mode in ["before_replace", "after_replace_sync"] {
        let dir = Sandbox::new();
        let s = dir.state(SAMPLE_ORIGINAL.as_bytes());
        let (_, meta) = read_all(&s).unwrap();
        let req = request("case-replace", &meta, 1, SAMPLE_SNAPSHOT);
        upload(&s, req.clone(), SAMPLE_SNAPSHOT);
        let handle = s.save_handle(&req.request_id).unwrap();
        let stage = handle.lock().unwrap().staging.clone();
        let before = Stamp::of(&fs::metadata(dir.0.join("sample.txt")).unwrap()).unwrap();
        std::env::set_var("NOTEWEAVE_FAIL_STAGE", mode);
        let result = s.commit_save(&req.request_id);
        std::env::remove_var("NOTEWEAVE_FAIL_STAGE");
        let error = result.expect_err("지정한 replace 경계에서 실패해야 해");
        assert_eq!(error.kind, "io");
        assert!(error.message.contains(mode), "{error}");
        assert!(error.message.contains("staging"), "{error}");
        let target = fs::read(dir.0.join("sample.txt")).unwrap();
        let expected = if mode == "before_replace" {
            SAMPLE_ORIGINAL
        } else {
            SAMPLE_SNAPSHOT
        };
        assert_eq!(target, expected.as_bytes());
        assert_eq!(fs::read(&stage).unwrap(), SAMPLE_SNAPSHOT.as_bytes());
        assert_eq!(
            fs::read(stage.with_extension("original")).unwrap(),
            SAMPLE_ORIGINAL.as_bytes()
        );
        if mode == "before_replace" {
            assert_eq!(
                fs::read(stage.with_extension("publish")).unwrap(),
                SAMPLE_SNAPSHOT.as_bytes()
            );
            assert_eq!(
                Stamp::of(&fs::metadata(dir.0.join("sample.txt")).unwrap()).unwrap(),
                before
            );
            assert!(lock(&s.core.inner).unwrap().committed_versions.is_empty());
        } else {
            assert!(!stage.with_extension("publish").exists());
            assert_ne!(
                Stamp::of(&fs::metadata(dir.0.join("sample.txt")).unwrap())
                    .unwrap()
                    .ino,
                before.ino
            );
            assert_eq!(
                lock(&s.core.inner)
                    .unwrap()
                    .committed_versions
                    .values()
                    .copied()
                    .collect::<Vec<_>>(),
                vec![1]
            );
        }
        let after = Stamp::of(&fs::metadata(dir.0.join("sample.txt")).unwrap()).unwrap();
        let artifacts: Vec<_> = [
            stage.clone(),
            stage.with_extension("original"),
            stage.with_extension("publish"),
        ]
        .into_iter()
        .filter(|path| path.exists())
        .map(|path| {
            let stamp = Stamp::of(&fs::metadata(&path).unwrap()).unwrap();
            let bytes = fs::read(&path).unwrap();
            (path, stamp, bytes)
        })
        .collect();
        assert_eq!(s.begin_save(req.clone()).unwrap_err(), error);
        assert_eq!(
            s.push_save(&req.request_id, 0, SAMPLE_MARKER).unwrap_err(),
            error
        );
        assert_eq!(s.commit_save(&req.request_id).unwrap_err(), error);
        s.cancel_save(&req.request_id).unwrap();
        assert_eq!(s.commit_save(&req.request_id).unwrap_err(), error);
        assert_eq!(
            Stamp::of(&fs::metadata(dir.0.join("sample.txt")).unwrap()).unwrap(),
            after
        );
        assert_eq!(fs::read(&stage).unwrap(), SAMPLE_SNAPSHOT.as_bytes());
        assert_eq!(
            fs::read(stage.with_extension("original")).unwrap(),
            SAMPLE_ORIGINAL.as_bytes()
        );
        for (path, stamp, bytes) in artifacts {
            assert_eq!(Stamp::of(&fs::metadata(&path).unwrap()).unwrap(), stamp);
            assert_eq!(fs::read(&path).unwrap(), bytes);
        }
        assert_eq!(
            stage.with_extension("publish").exists(),
            mode == "before_replace"
        );
        eprintln!(
            "replace {}",
            serde_json::json!({"mode":mode,"error":error,
            "targetBytes":target.len(),"stageBytes":SAMPLE_SNAPSHOT.len(),"backupBytes":SAMPLE_ORIGINAL.len(),
            "publishExists":stage.with_extension("publish").exists(),"replayStampUnchanged":true,
            "targetSha256":format!("{:x}",Sha256::digest(&target)),
            "stageSha256":format!("{:x}",Sha256::digest(fs::read(&stage).unwrap())),
            "backupSha256":format!("{:x}",Sha256::digest(fs::read(stage.with_extension("original")).unwrap()))})
        );
    }
}

#[test]
fn partial_upload_enospc_keeps_original_and_incomplete_stage() {
    let _env_guard = ENV_LOCK.lock().unwrap();
    let dir = Sandbox::new();
    let s = dir.state(SAMPLE_ORIGINAL.as_bytes());
    let (_, meta) = read_all(&s).unwrap();
    let req = request("case-upload", &meta, 1, SAMPLE_SNAPSHOT);
    s.begin_save(req.clone()).unwrap();
    s.push_save(&req.request_id, 0, SAMPLE_MARKER).unwrap();
    let stage = s
        .save_handle(&req.request_id)
        .unwrap()
        .lock()
        .unwrap()
        .staging
        .clone();
    let before = Stamp::of(&fs::metadata(dir.0.join("sample.txt")).unwrap()).unwrap();
    std::env::set_var("NOTEWEAVE_FAIL_STAGE", "upload_after_prefix_enospc");
    let result = s.push_save(&req.request_id, 1, SAMPLE_ORIGINAL);
    std::env::remove_var("NOTEWEAVE_FAIL_STAGE");
    let error = result.expect_err("seq1 일부 쓰기 뒤 ENOSPC여야 해");
    assert_eq!(error.kind, "io");
    assert!(error.message.contains("os error 28"), "{error}");
    assert!(error.message.contains("staging"));
    let partial = format!("{SAMPLE_MARKER}한글");
    assert_eq!(partial.len(), 18);
    assert_eq!(fs::read(&stage).unwrap(), partial.as_bytes());
    assert_ne!(fs::read(&stage).unwrap(), SAMPLE_SNAPSHOT.as_bytes());
    let stage_before = Stamp::of(&fs::metadata(&stage).unwrap()).unwrap();
    assert_eq!(
        s.push_save(&req.request_id, 1, SAMPLE_ORIGINAL).unwrap_err(),
        error
    );
    assert_eq!(s.begin_save(req).unwrap_err(), error);
    assert_eq!(s.commit_save("case-upload").unwrap_err(), error);
    s.cancel_save("case-upload").unwrap();
    assert_eq!(s.commit_save("case-upload").unwrap_err(), error);
    assert_eq!(
        Stamp::of(&fs::metadata(&stage).unwrap()).unwrap(),
        stage_before
    );
    assert_eq!(fs::read(&stage).unwrap(), partial.as_bytes());
    assert_eq!(
        fs::read(dir.0.join("sample.txt")).unwrap(),
        SAMPLE_ORIGINAL.as_bytes()
    );
    assert_eq!(
        Stamp::of(&fs::metadata(dir.0.join("sample.txt")).unwrap()).unwrap(),
        before
    );
    assert!(!stage.with_extension("original").exists());
    assert!(!stage.with_extension("publish").exists());
    assert!(lock(&s.core.inner).unwrap().committed_versions.is_empty());
    eprintln!(
        "upload {}",
        serde_json::json!({"error":error,"targetBytes":SAMPLE_ORIGINAL.len(),
        "stageBytes":partial.len(),"completeSnapshotBytes":SAMPLE_SNAPSHOT.len(),"replayStampUnchanged":true,
        "targetSha256":format!("{:x}",Sha256::digest(fs::read(dir.0.join("sample.txt")).unwrap())),
        "stageSha256":format!("{:x}",Sha256::digest(fs::read(&stage).unwrap()))})
    );
}

#[test]
fn save_ack_watermark_budget_keeps_existing_keys_and_rechecks_pending_commit() {
    let _env_guard=ENV_LOCK.lock().unwrap();let dir=Sandbox::new();let s=dir.state(b"base");let (_,meta)=read_all(&s).unwrap();
    let mut pending=request("budget-pending",&meta,1,"pending");pending.edit_session_id="late-session".into();upload(&s,pending,"pending");
    let target=s.core.target("sample.txt").unwrap();
    // 세션 경계 상태를 고정해 1024번의 무관한 디스크 저장 없이 예산 경쟁을 판별해.
    {let mut inner=lock(&s.core.inner).unwrap();inner.committed_versions.insert((target.clone(),"session-a".into()),1);
        for n in 1..MAX_EDIT_SESSIONS_PER_TARGET {inner.committed_versions.insert((target.clone(),format!("session-{n}")),1);}}
    assert_eq!(s.commit_save("budget-pending").unwrap_err().kind,"budget");
    assert!(s.ack_save("budget-pending",&meta.revision,1).is_err());assert_eq!(fs::read(&target).unwrap(),b"base");
    assert!(lock(&s.core.inner).unwrap().saves.get("budget-pending").is_some());
    let mut excess=request("budget-new",&meta,2,"new");excess.edit_session_id="new-session".into();assert_eq!(s.begin_save(excess).unwrap_err().kind,"budget");
    assert_eq!(s.begin_save(request("budget-old",&meta,1,"old")).unwrap_err().kind,"stale");
    upload(&s,request("budget-existing",&meta,2,"allowed"),"allowed");let done=s.commit_save("budget-existing").unwrap();s.ack_save("budget-existing",&done.revision,2).unwrap();
    assert_eq!(fs::read(&target).unwrap(),b"allowed");assert_eq!(s.save_lifetime_counts_for_test(),(1,MAX_EDIT_SESSIONS_PER_TARGET));
    let failed=lock(&s.core.inner).unwrap().saves.get("budget-pending").cloned().unwrap();let stage=lock(&failed).unwrap().staging.clone();assert_eq!(fs::read(stage).unwrap(),b"pending");
}

#[test]
fn directory_sync_fd_pins_identity_and_rejects_symlink_or_regular_file() {
    let b = Sandbox::new();
    let path = b.0.join("parent"); fs::create_dir(&path).unwrap();
    let expected = identity(&path).unwrap();
    let pinned = open_directory_for_sync(&path, expected).unwrap();
    pinned.sync_all().unwrap();
    assert!(open_directory_for_sync(&path, (expected.0, expected.1.wrapping_add(1))).is_err());
    let old = b.0.join("previous"); fs::rename(&path, &old).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(open_directory_for_sync(&path, expected).is_err());
    fs::remove_dir(&path).unwrap();
    std::os::unix::fs::symlink(&old, &path).unwrap();
    assert!(open_directory_for_sync(&path, expected).is_err());
    fs::remove_file(&path).unwrap(); fs::write(&path, b"regular").unwrap();
    assert!(open_directory_for_sync(&path, identity(&path).unwrap()).is_err());
}
