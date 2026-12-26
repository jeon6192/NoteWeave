use super::*;
use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};
static NEXT: AtomicU64 = AtomicU64::new(1);
struct Sandbox(PathBuf);
impl Sandbox {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!(
            "nw-desktop-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&p).unwrap();
        fs::create_dir(p.join("original")).unwrap();
        Self(p)
    }
    fn file(&self, name: &str, bytes: &[u8]) -> PathBuf {
        let p = self.0.join("original").join(name);
        fs::write(&p, bytes).unwrap();
        p
    }
    fn state(&self) -> DesktopState {
        DesktopState::new(self.0.join("cache")).unwrap()
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn open(s: &DesktopState, p: PathBuf) -> DesktopReadTicket {
    let q = s.enqueue_open(p).unwrap();
    s.open_pending(&q.request_id).unwrap()
}
fn body(s: &DesktopState, t: &DesktopReadTicket) -> Result<(String, String), AppError> {
    let mut text = String::new();
    loop {
        let p = s.read(&t.document_id, &t.read_id)?;
        text.push_str(&p.text);
        if p.done {
            let m = p.metadata.unwrap();
            assert_eq!(m.document_id, t.document_id);
            return Ok((text, m.revision));
        }
    }
}
fn req(t: &DesktopReadTicket, id: &str, revision: &str, text: &str, version: u64) -> SaveRequest {
    SaveRequest {
        request_id: id.into(),
        document_id: t.document_id.clone(),
        edit_session_id: "edit-a".into(),
        buffer_version: version,
        expected_revision: revision.into(),
        expected_utf16_length: text.encode_utf16().count() as u64,
    }
}
fn upload(s: &DesktopState, t: &DesktopReadTicket, r: SaveRequest, text: &str) {
    let id = r.request_id.clone();
    s.begin_save(r).unwrap();
    s.chunk(&t.document_id, &id, 0, text).unwrap();
}
fn cache_artifacts(root: &PathBuf) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for e in fs::read_dir(root).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() {
            out.extend(cache_artifacts(&p));
        } else {
            out.push(p);
        }
    }
    out
}
#[test]
fn desktop_bom_crlf_exact_save_reopen_and_binding() {
    let b = Sandbox::new();
    let p = b.file("sample.txt", b"\xef\xbb\xbfhello\r\nlast");
    b.file("sibling.txt", b"secret");
    let s = b.state();
    let t = open(&s, p.clone());
    assert!(t.bom);
    let (text, rev) = body(&s, &t).unwrap();
    assert_eq!(text, "hello\r\nlast");
    assert!(!b.0.join("original/.noteweave-staging").exists());
    assert_eq!(fs::read_dir(b.0.join("original")).unwrap().count(), 2);
    let new = "\u{feff}hello\r\nlast!";
    let r = req(&t, "save-one", &rev, new, 2);
    upload(&s, &t, r.clone(), new);
    s.chunk(&t.document_id, "save-one", 0, new).unwrap();
    assert!(s.chunk("unknown", "save-one", 0, new).is_err());
    let saved = s.commit(&t.document_id, "save-one").unwrap();
    assert_eq!(s.commit(&t.document_id, "save-one").unwrap(), saved);
    assert_eq!(s.begin_save(r).unwrap().completed, Some(saved));
    assert_eq!(fs::read(&p).unwrap(), new.as_bytes());
    assert_eq!(
        fs::read(b.0.join("original/sibling.txt")).unwrap(),
        b"secret"
    );
    let newer = open(&s, p);
    assert_ne!(newer.document_id, t.document_id);
    assert!(s.read(&newer.document_id, &t.read_id).is_err());
    assert_eq!(body(&s, &newer).unwrap().0, "hello\r\nlast!");
    assert_eq!(cache_artifacts(&b.0.join("cache")).len(), 2);
}
#[test]
fn desktop_conflict_and_release_preserve_snapshot() {
    let b = Sandbox::new();
    let p = b.file("one.md", b"original\n");
    let s = b.state();
    let t = open(&s, p.clone());
    let (_, rev) = body(&s, &t).unwrap();
    upload(
        &s,
        &t,
        req(&t, "conflict", &rev, "snapshot\n", 3),
        "snapshot\n",
    );
    fs::write(&p, b"EXTERNAL\n").unwrap();
    let err = s.commit(&t.document_id, "conflict").unwrap_err();
    assert_eq!(err.kind, "conflict");
    assert_eq!(s.commit(&t.document_id, "conflict").unwrap_err(), err);
    let artifacts = cache_artifacts(&b.0.join("cache"));
    assert!(artifacts
        .iter()
        .any(|p| fs::read(p).unwrap() == b"snapshot\n"));
    s.release(&t.document_id).unwrap();
    assert!(s.commit(&t.document_id, "conflict").is_err());
    assert_eq!(fs::read(&p).unwrap(), b"EXTERNAL\n");
    assert_eq!(cache_artifacts(&b.0.join("cache")), artifacts);
}
#[test]
fn desktop_read_only_open_invalid_utf8_and_alias_scope() {
    let b = Sandbox::new();
    let p = b.file("one.sql", b"select 1;\n");
    fs::set_permissions(&p, fs::Permissions::from_mode(0o444)).unwrap();
    let s = b.state();
    let t = open(&s, p.clone());
    let (_, rev) = body(&s, &t).unwrap();
    upload(&s, &t, req(&t, "readonly", &rev, "new", 2), "new");
    assert_eq!(s.commit(&t.document_id, "readonly").unwrap_err().kind, "io");
    assert_eq!(fs::read(&p).unwrap(), b"select 1;\n");
    assert_eq!(fs::metadata(&p).unwrap().mode() & 0o777, 0o444);
    let invalid = b.file("bad.txt", b"\xff");
    let bad = open(&s, invalid);
    assert_eq!(body(&s, &bad).unwrap_err().kind, "encoding");
    let alias = b.0.join("original/alias.sql");
    fs::hard_link(&p, &alias).unwrap();
    assert!(s.open_selected(alias).is_err());
    // 모르는 확장자와 확장자 없는 이름도 글자 파일이면 열고, 이미지 같은 파일은 막아.
    assert_eq!(s.enqueue_open(b.file("blocked.bin", b"\x89PNG\r\n\x1a\n\0\0")).unwrap_err().kind, "format");
    for name in ["Dockerfile", "a.rules"] {
        let t = open(&s, b.file(name, b"text\n"));
        assert_eq!(body(&s, &t).unwrap().0, "text\n");
    }
}
#[test]
fn cp949_keeps_encoding_on_save_and_refuses_characters_it_cannot_hold() {
    let b = Sandbox::new();
    // "이름,값\r\n가,1\r\n"
    let original = b"\xc0\xcc\xb8\xa7,\xb0\xaa\r\n\xb0\xa1,1\r\n";
    let p = b.file("excel.csv", original);
    let s = b.state();
    let t = open(&s, p.clone());
    let (text, rev) = body(&s, &t).unwrap();
    assert_eq!(text, "이름,값\r\n가,1\r\n");
    let refused = "이름,😀\r\n";
    s.begin_save(req(&t, "emoji", &rev, refused, 2)).unwrap();
    assert_eq!(s.chunk(&t.document_id, "emoji", 0, refused).unwrap_err().kind, "encoding");
    assert_eq!(fs::read(&p).unwrap(), original);
    upload(&s, &t, req(&t, "same", &rev, &text, 3), &text);
    let saved = s.commit(&t.document_id, "same").unwrap();
    assert_eq!((fs::read(&p).unwrap().as_slice(), saved.encoding.as_str()), (&original[..], "cp949"));
    // 한글을 모두 지웠다가 다시 써도 처음 인코딩을 지켜.
    upload(&s, &t, req(&t, "ascii", &saved.revision, "a", 4), "a");
    let saved = s.commit(&t.document_id, "ascii").unwrap();
    // 저장 전에 디스크와 비교하려고 다시 읽어도 마찬가지야.
    let compared = s.retry_read(&t.document_id).unwrap();
    assert_eq!(body(&s, &compared).unwrap().0, "a");
    upload(&s, &t, req(&t, "again", &saved.revision, "가나", 5), "가나");
    s.commit(&t.document_id, "again").unwrap();
    assert_eq!(fs::read(&p).unwrap(), b"\xb0\xa1\xb3\xaa");
}
#[test]
fn desktop_same_file_reverse_version_and_cross_request() {
    let b = Sandbox::new();
    let p = b.file("one.txt", b"old");
    let s = b.state();
    let a = open(&s, p.clone());
    let (_, rev) = body(&s, &a).unwrap();
    let alias = b.0.join("alias.txt");
    symlink(&p, &alias).unwrap();
    let c = open(&s, alias);
    let (_, rev2) = body(&s, &c).unwrap();
    assert_eq!(rev, rev2);
    upload(&s, &a, req(&a, "v1", &rev, "v1", 1), "v1");
    upload(&s, &c, req(&c, "v2", &rev, "v2", 2), "v2");
    assert!(s.commit(&a.document_id, "v2").is_err());
    s.commit(&c.document_id, "v2").unwrap();
    assert_eq!(s.commit(&a.document_id, "v1").unwrap_err().kind, "stale");
    s.release(&a.document_id).unwrap();
    assert_eq!(fs::read(&p).unwrap(), b"v2");
    let still_shared = open(&s, p.clone());
    let (_, shared_revision) = body(&s, &still_shared).unwrap();
    assert_eq!(s.begin_save(req(&still_shared, "shared-old", &shared_revision, "old", 1)).unwrap_err().kind, "stale");
    s.release(&still_shared.document_id).unwrap();
    s.release(&c.document_id).unwrap();
    let n = open(&s, p.clone());
    let (_, r) = body(&s, &n).unwrap();
    // 마지막 해제 뒤 새 native DocID는 새 권한 수명이야. 현재 revision은 계속 검증해.
    assert_eq!(s.begin_save(req(&a, "expired-id", &r, "late", 1)).unwrap_err().kind, "scope");
    assert_eq!(s.begin_save(req(&n, "old-revision", &rev, "late", 1)).unwrap_err().kind, "conflict");
    upload(&s, &n, req(&n, "late", &r, "late", 1), "late");
    let done = s.commit(&n.document_id, "late").unwrap();
    s.ack_save(&n.document_id, "late", &done.revision, 1).unwrap();
    assert_eq!(fs::read(&p).unwrap(), b"late");
    s.release(&n.document_id).unwrap();
}
#[test]
fn desktop_chunk_replacement_generation_and_pending_cancel() {
    let b = Sandbox::new();
    let p = b.file("one.txt", &vec![b'x'; 1024 * 1024 + 7]);
    let s = b.state();
    let q = s.enqueue_open(p.clone()).unwrap();
    assert_eq!(s.core.inner.lock().unwrap().pending.front().unwrap().0.request_id, q.request_id);
    s.dismiss(&q.request_id).unwrap();
    assert!(s.core.inner.lock().unwrap().pending.is_empty());
    let t = open(&s, p.clone());
    let first = s.read(&t.document_id, &t.read_id).unwrap();
    assert!(!first.done);
    let replacement = b.file("replacement.txt", b"new");
    fs::rename(replacement, &p).unwrap();
    assert!(body(&s, &t).is_err());
}
#[test]
#[cfg(target_os = "macos")]
fn desktop_xattr_save_preserves_value_and_snapshot() {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    unsafe extern "C" {
        fn setxattr(
            path: *const std::ffi::c_char,
            name: *const std::ffi::c_char,
            value: *const std::ffi::c_void,
            size: usize,
            position: u32,
            options: i32,
        ) -> i32;
    }
    let b = Sandbox::new();
    let p = b.file("attr.txt", b"original");
    let path = CString::new(p.as_os_str().as_bytes()).unwrap();
    let key = CString::new("com.noteweave.synthetic").unwrap();
    assert_eq!(
        unsafe {
            setxattr(
                path.as_ptr(),
                key.as_ptr(),
                b"metadata".as_ptr().cast(),
                8,
                0,
                0,
            )
        },
        0
    );
    let s = b.state();
    let t = open(&s, p.clone());
    let (_, rev) = body(&s, &t).unwrap();
    upload(&s, &t, req(&t, "metadata", &rev, "snapshot", 2), "snapshot");
    s.commit(&t.document_id, "metadata").unwrap();
    assert_eq!(fs::read(&p).unwrap(), b"snapshot");
    assert!(cache_artifacts(&b.0.join("cache"))
        .iter()
        .any(|p| fs::read(p).unwrap() == b"snapshot"));
    assert!(crate::files::desktop_metadata_for_test(&p)
        .iter()
        .any(|(k, v)| k == b"com.noteweave.synthetic" && v == b"metadata"));
}

#[test]
#[cfg(target_os = "macos")]
fn desktop_system_xattrs_save_preserves_observed_metadata_and_bytes() {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    unsafe extern "C" {
        fn setxattr(
            path: *const std::ffi::c_char,
            name: *const std::ffi::c_char,
            value: *const std::ffi::c_void,
            size: usize,
            position: u32,
            options: i32,
        ) -> i32;
    }
    let b = Sandbox::new();
    let original = "\u{feff}한글\r\n끝\r\n";
    let snapshot = "\u{feff}한글!\r\n끝\r\n";
    let p = b.file("system %2F # 한글.md", original.as_bytes());
    let path = CString::new(p.as_os_str().as_bytes()).unwrap();
    // 합성 값만 사용해. OS가 정규화할 수 있어 set 인자 대신 실제 원본 관측값을 보존해.
    for (name, value) in [
        ("com.apple.macl", vec![0u8; 72]),
        ("com.apple.provenance", vec![0u8; 11]),
        ("com.apple.quarantine", b"0081;00000000;NoteWeave;".to_vec()),
        ("com.noteweave.empty", vec![]),
        ("com.noteweave.synthetic", b"metadata".to_vec()),
    ] {
        let key = CString::new(name).unwrap();
        assert_eq!(
            unsafe {
                setxattr(
                    path.as_ptr(),
                    key.as_ptr(),
                    value.as_ptr().cast(),
                    value.len(),
                    0,
                    0,
                )
            },
            0,
            "합성 속성 준비 실패: {name}"
        );
    }
    let before = crate::files::desktop_metadata_for_test(&p);
    for key in [
        b"com.apple.macl".as_slice(),
        b"com.apple.provenance",
        b"com.apple.quarantine",
        b"com.noteweave.empty",
        b"com.noteweave.synthetic",
    ] {
        assert!(before.iter().any(|(name, _)| name == key));
    }
    let mode = fs::metadata(&p).unwrap().mode();
    let s = b.state();
    let t = open(&s, p.clone());
    let (text, rev) = body(&s, &t).unwrap();
    assert_eq!(text, "한글\r\n끝\r\n");
    upload(
        &s,
        &t,
        req(&t, "system-metadata", &rev, snapshot, 2),
        snapshot,
    );
    let saved = s.commit(&t.document_id, "system-metadata").unwrap();
    assert_eq!(s.commit(&t.document_id, "system-metadata").unwrap(), saved);
    assert_eq!(fs::read(&p).unwrap(), snapshot.as_bytes());
    assert_eq!(fs::metadata(&p).unwrap().mode(), mode);
    assert_eq!(crate::files::desktop_metadata_for_test(&p), before);
    let artifacts = cache_artifacts(&b.0.join("cache"));
    assert!(artifacts
        .iter()
        .any(|p| fs::read(p).unwrap() == original.as_bytes()));
    assert!(artifacts
        .iter()
        .any(|p| fs::read(p).unwrap() == snapshot.as_bytes()));
    let reopened = open(&s, p);
    assert_eq!(body(&s, &reopened).unwrap().0, "한글!\r\n끝\r\n");

    // 기존의 본문 결합 속성 거부도 유지해. 성공으로 승격하거나 stage를 지우면 안 돼.
    let p = b.file("resource-fork.txt", b"original\r\n");
    let path = CString::new(p.as_os_str().as_bytes()).unwrap();
    let key = CString::new("com.apple.ResourceFork").unwrap();
    assert_eq!(
        unsafe {
            setxattr(
                path.as_ptr(),
                key.as_ptr(),
                b"fork".as_ptr().cast(),
                4,
                0,
                0,
            )
        },
        0
    );
    let t = open(&s, p.clone());
    let (_, rev) = body(&s, &t).unwrap();
    let request = req(&t, "unsupported-metadata", &rev, "snapshot\r\n", 3);
    upload(&s, &t, request.clone(), "snapshot\r\n");
    let rejected = s
        .commit(&t.document_id, "unsupported-metadata")
        .unwrap_err();
    assert_eq!(rejected.kind, "metadata");
    assert_eq!(
        s.commit(&t.document_id, "unsupported-metadata")
            .unwrap_err(),
        rejected
    );
    assert!(s.begin_save(request).is_err());
    s.release(&t.document_id).unwrap();
    assert_eq!(fs::read(&p).unwrap(), b"original\r\n");
    assert!(cache_artifacts(&b.0.join("cache"))
        .iter()
        .any(|p| fs::read(p).unwrap() == b"snapshot\r\n"));
}

#[test]
#[cfg(target_os = "macos")]
fn desktop_foundation_replace_missing_candidate_keeps_original() {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    unsafe extern "C" {
        fn nw_macos_safe_replace(
            target: *const std::ffi::c_char,
            publication: *const std::ffi::c_char,
            error_code: *mut i64,
        ) -> i32;
    }
    let b = Sandbox::new();
    let p = b.file("original.txt", b"original\r\n");
    let metadata = crate::files::desktop_metadata_for_test(&p);
    let mode = fs::metadata(&p).unwrap().mode();
    let original = CString::new(p.as_os_str().as_bytes()).unwrap();
    let missing = CString::new(b.0.join("missing.publish").as_os_str().as_bytes()).unwrap();
    let mut code = 0;
    assert_eq!(
        unsafe { nw_macos_safe_replace(original.as_ptr(), missing.as_ptr(), &mut code) },
        0
    );
    assert_ne!(code, 0);
    assert_eq!(fs::read(&p).unwrap(), b"original\r\n");
    assert_eq!(fs::metadata(&p).unwrap().mode(), mode);
    assert_eq!(crate::files::desktop_metadata_for_test(&p), metadata);
}

#[test]
fn desktop_release_after_begin_conflict_does_not_lose_artifacts_or_stall() {
    let b = Sandbox::new();
    let p = b.file("one.txt", b"old");
    let s = b.state();
    let t = open(&s, p.clone());
    let (_, rev) = body(&s, &t).unwrap();
    fs::write(&p, b"external").unwrap();
    assert_eq!(
        s.begin_save(req(&t, "begin-conflict", &rev, "new", 1))
            .unwrap_err()
            .kind,
        "conflict"
    );
    s.release(&t.document_id).unwrap();
    assert_eq!(fs::read(p).unwrap(), b"external");
}

#[test]
fn desktop_read_bom_empty_and_utf8_chunk_boundaries() {
    let b = Sandbox::new();
    let s = b.state();
    let mut boundary = vec![b'x'; 1024 * 1024 - 1];
    boundary.extend_from_slice("한글\r\n".as_bytes());
    for (index, raw) in [vec![], b"\xef\xbb\xbf".to_vec(), b"\xef\xbb\xbf# md\r\n".to_vec(), boundary].into_iter().enumerate() {
        let p = b.file(&format!("boundary-{index}.md"), &raw);
        let t = open(&s, p.clone());
        let bom = raw.starts_with(b"\xef\xbb\xbf");
        assert_eq!(t.bom, bom);
        let (text, _) = body(&s, &t).unwrap();
        assert_eq!(text.as_bytes(), if bom { &raw[3..] } else { &raw[..] });
        assert_eq!(fs::read(p).unwrap(), raw);
    }
    let mut incomplete = vec![b'x'; 1024 * 1024 - 1];
    incomplete.extend_from_slice(&[0xed, 0x95]);
    let p = b.file("incomplete.txt", &incomplete);
    let t = open(&s, p.clone());
    assert!(body(&s, &t).is_err());
    assert_eq!(fs::read(p).unwrap(), incomplete);
}

#[test]
#[cfg(target_os = "macos")]
fn desktop_read_metadata_change_diagnoses_strict_generation_without_content_change() {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    unsafe extern "C" {
        fn setxattr(path: *const std::ffi::c_char, name: *const std::ffi::c_char,
            value: *const std::ffi::c_void, size: usize, position: u32, options: i32) -> i32;
    }
    let b = Sandbox::new();
    let raw = b"\xef\xbb\xbf# synthetic\r\n";
    let p = b.file("metadata.md", raw);
    let s = b.state();
    let t = open(&s, p.clone());
    assert!(!s.read(&t.document_id, &t.read_id).unwrap().done);
    let before = fs::metadata(&p).unwrap();
    let path = CString::new(p.as_os_str().as_bytes()).unwrap();
    let key = CString::new("com.noteweave.read-generation").unwrap();
    assert_eq!(unsafe { setxattr(path.as_ptr(), key.as_ptr(), b"test".as_ptr().cast(), 4, 0, 0) }, 0);
    let after = fs::metadata(&p).unwrap();
    assert_eq!((before.ino(), before.len(), before.mtime(), before.mtime_nsec()),
        (after.ino(), after.len(), after.mtime(), after.mtime_nsec()));
    assert_ne!((before.ctime(), before.ctime_nsec()), (after.ctime(), after.ctime_nsec()));
    let err = body(&s, &t).unwrap_err();
    assert_eq!(err.kind, "conflict");
    assert!(err.message.contains("stamp=false digest=true bom=true length=true"), "{}", err.message);
    assert!(err.message.contains("identity=true size=true mtime=true ctime=false"), "{}", err.message);
    assert_eq!(fs::read(&p).unwrap(), raw);
    let reopened = open(&s, p.clone());
    assert_eq!(body(&s, &reopened).unwrap().0, "# synthetic\r\n");
}

#[test]
fn desktop_save_ack_reclaims_160_successes_and_preserves_watermark() {
    let output=std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact","desktop::tests::desktop_save_ack_160_child","--ignored","--nocapture"]).output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
}
#[test]
#[ignore]
fn desktop_save_ack_160_child() {
    let b=Sandbox::new();let p=b.file("ack.md",b"start");let s=b.state();let t=open(&s,p.clone());let (_,mut rev)=body(&s,&t).unwrap();
    let fd_base=fs::read_dir("/dev/fd").unwrap().count();
    for v in 1..=160 {
        let text=format!("snapshot-{v}\r\n");let id=format!("ack-{v}");
        let original_request=req(&t,&id,&rev,&text,v);
        upload(&s,&t,original_request.clone(),&text);
        let saved=s.commit(&t.document_id,&id).unwrap();assert_eq!(saved.saved_buffer_version,v);
        assert_eq!(s.commit(&t.document_id,&id).unwrap(),saved);
        assert!(s.ack_save(&t.document_id,&id,&saved.revision,v+1).is_err());
        s.ack_save(&t.document_id,&id,&saved.revision,v).unwrap();
        if v==160 { assert_eq!(s.begin_save(original_request).unwrap_err().kind,"stale"); }

        assert!(s.commit(&t.document_id,&id).is_err());assert!(s.chunk(&t.document_id,&id,0,&text).is_err());
        assert!(s.core.inner.lock().unwrap().requests.is_empty());
        assert_eq!(s.document(&t.document_id).unwrap().state.save_lifetime_counts_for_test(), (0,1));
        assert_eq!(fs::read(&p).unwrap(),text.as_bytes());
        assert!(cache_artifacts(&b.0.join("cache")).is_empty());
        rev=saved.revision;
    }
    assert!(fs::read_dir("/dev/fd").unwrap().count()<=fd_base+8);
    let old=req(&t,"old-retry",&rev,"old",1);assert_eq!(s.begin_save(old).unwrap_err().kind,"stale");
    assert!(s.core.inner.lock().unwrap().requests.is_empty());
    let reopened=open(&s,p);assert_eq!(body(&s,&reopened).unwrap().0,"snapshot-160\r\n");
    upload(&s,&t,req(&t,"ack-160",&rev,"new lifetime",161),"new lifetime");
    let saved=s.commit(&t.document_id,"ack-160").unwrap();
    s.ack_save(&t.document_id,"ack-160",&saved.revision,161).unwrap();

}
#[test]
fn desktop_save_ack_wrong_owner_failed_cancelled_and_external_change_preserve_artifacts() {
    let b=Sandbox::new();let p=b.file("ack.txt",b"initial");let s=b.state();let t=open(&s,p.clone());let (_,rev)=body(&s,&t).unwrap();
    let other=open(&s,p.clone());let _=body(&s,&other).unwrap();
    upload(&s,&t,req(&t,"ok",&rev,"saved",1),"saved");
    assert!(s.ack_save(&t.document_id,"ok",&rev,1).is_err());
    let done=s.commit(&t.document_id,"ok").unwrap();
    assert!(s.ack_save(&other.document_id,"ok",&done.revision,1).is_err());
    assert!(s.ack_save(&t.document_id,"ok","wrong",1).is_err());
    fs::write(&p,b"external").unwrap();let before=cache_artifacts(&b.0.join("cache"));assert_eq!(before.len(),2);
    assert_eq!(s.ack_save(&t.document_id,"ok",&done.revision,1).unwrap_err().kind,"ack_cleanup");
    assert_eq!(cache_artifacts(&b.0.join("cache")).len(),2);assert_eq!(fs::read(&p).unwrap(),b"external");
    assert!(s.commit(&t.document_id,"ok").is_err());assert!(s.core.inner.lock().unwrap().requests.is_empty());
    let fresh=open(&s,p.clone());let (_,rev)=body(&s,&fresh).unwrap();
    upload(&s,&fresh,req(&fresh,"failed",&rev,"snapshot",2),"snapshot");fs::write(&p,b"conflict").unwrap();assert!(s.commit(&fresh.document_id,"failed").is_err());
    let artifacts=cache_artifacts(&b.0.join("cache"));assert!(s.ack_save(&fresh.document_id,"failed",&rev,2).is_err());assert_eq!(cache_artifacts(&b.0.join("cache")).len(),artifacts.len());
    let latest=open(&s,p);let (_,rev)=body(&s,&latest).unwrap();upload(&s,&latest,req(&latest,"cancelled",&rev,"partial",3),"partial");s.cancel_save(&latest.document_id,"cancelled").unwrap();
    let count=cache_artifacts(&b.0.join("cache")).len();assert!(s.ack_save(&latest.document_id,"cancelled",&rev,3).is_err());assert_eq!(cache_artifacts(&b.0.join("cache")).len(),count);
}

#[test]
fn desktop_save_ack_artifact_replacement_and_cleanup_permission_errors_warn_only() {
    for replace in [false,true] {
        let b=Sandbox::new();let p=b.file("ack.md",b"initial");let s=b.state();let t=open(&s,p.clone());let (_,rev)=body(&s,&t).unwrap();
        upload(&s,&t,req(&t,"ack-warning",&rev,"saved",1),"saved");let done=s.commit(&t.document_id,"ack-warning").unwrap();
        let artifacts=cache_artifacts(&b.0.join("cache"));let stage=artifacts.iter().find(|p|p.extension().is_some_and(|e|e=="stage")).unwrap();let folder=stage.parent().unwrap();
        let outside=b.file("untouched.txt",b"untouched");
        if replace {
            fs::rename(stage,stage.with_extension("keep")).unwrap();symlink(&outside,stage).unwrap();
        } else {fs::set_permissions(folder,fs::Permissions::from_mode(0o500)).unwrap();}
        let error=s.ack_save(&t.document_id,"ack-warning",&done.revision,1).unwrap_err();assert_eq!(error.kind,"ack_cleanup");
        assert!(s.core.inner.lock().unwrap().requests.is_empty());assert_eq!(s.document(&t.document_id).unwrap().state.save_lifetime_counts_for_test(),(0,1));
        assert_eq!(fs::read(&p).unwrap(),b"saved");assert_eq!(fs::read(outside).unwrap(),b"untouched");
        assert!(cache_artifacts(&b.0.join("cache")).iter().any(|p|p.extension().is_some_and(|e|e=="original")));
        fs::set_permissions(folder,fs::Permissions::from_mode(0o700)).unwrap();
    }
}

#[test]
fn desktop_retry_read_after_eof_conflict_uses_new_generation_and_same_document() {
    let b=Sandbox::new();let p=b.file("retry.md",b"before");let other_path=b.file("other.txt",b"untouched");let s=b.state();
    let initial=open(&s,p.clone());let (_,old_revision)=body(&s,&initial).unwrap();let old=s.retry_read(&initial.document_id).unwrap();
    let other=open(&s,other_path);let other_chunk=s.read(&other.document_id,&other.read_id).unwrap();assert!(!other_chunk.done);assert_eq!(other_chunk.text,"untouched");
    assert_eq!(s.read(&old.document_id,&old.read_id).unwrap().text,"before");
    let raw=b"\xef\xbb\xbf# current\r\nlast";fs::write(&p,raw).unwrap();
    assert_eq!(body(&s,&old).unwrap_err().kind,"conflict");
    let fresh=s.retry_read(&old.document_id).unwrap();assert_eq!(fresh.document_id,old.document_id);assert_ne!(fresh.read_id,old.read_id);
    assert!(fresh.bom);assert_eq!(fresh.bytes,raw.len() as u64);assert_eq!(s.selected_path(&fresh.document_id).unwrap(),fs::canonicalize(&p).unwrap());
    assert!(s.read(&fresh.document_id,&old.read_id).is_err());assert!(s.read(&other.document_id,&fresh.read_id).is_err());
    let (text,revision)=body(&s,&fresh).unwrap();assert_eq!(text,"# current\r\nlast");assert_ne!(revision,old_revision);
    let independent=open(&s,p.clone());assert_eq!(body(&s,&independent).unwrap().1,revision);
    assert_eq!(body(&s,&other).unwrap().0,"");assert_eq!(fs::read(&p).unwrap(),raw);
    s.release(&fresh.document_id).unwrap();assert!(s.retry_read(&fresh.document_id).is_err());assert!(s.selected_path(&fresh.document_id).is_err());
}
#[test]
fn desktop_retry_read_cancels_old_reads_and_allows_large_ticket_cancel_without_body() {
    let b=Sandbox::new();let p=b.file("retry.txt",b"old");let s=b.state();let old=open(&s,p.clone());
    let replacement=b.file("replacement.txt",&vec![b'x';8*1024*1024+1]);fs::rename(replacement,&p).unwrap();
    let fresh=s.retry_read(&old.document_id).unwrap();assert_eq!(fresh.bytes,8*1024*1024+1);assert_eq!(fresh.document_id,old.document_id);
    assert!(s.read(&old.document_id,&old.read_id).is_err());assert_eq!(s.core.inner.lock().unwrap().reads.len(),1);
    s.cancel_read(&fresh.document_id,&fresh.read_id).unwrap();assert!(s.core.inner.lock().unwrap().reads.is_empty());
    assert_eq!(s.selected_path(&fresh.document_id).unwrap(),fs::canonicalize(&p).unwrap());s.release(&fresh.document_id).unwrap();assert!(s.retry_read(&fresh.document_id).is_err());
}
#[test]
fn desktop_retry_read_and_selected_path_revalidate_scope_and_release_race() {
    for hardlink in [false,true] {
        let b=Sandbox::new();let p=b.file("retry.md",b"original");let outside=b.file("other.md",b"untouched");let s=b.state();let t=open(&s,p.clone());
        if hardlink {fs::hard_link(&p,b.0.join("alias")).unwrap();} else {fs::remove_file(&p).unwrap();symlink(&outside,&p).unwrap();}
        assert!(s.selected_path(&t.document_id).is_err());assert!(s.retry_read(&t.document_id).is_err());assert!(s.read(&t.document_id,&t.read_id).is_err());assert_eq!(fs::read(outside).unwrap(),b"untouched");
        s.release(&t.document_id).unwrap();
    }
    let b=Sandbox::new();let p=b.file("retry.txt",b"safe");let s=b.state();let t=open(&s,p);let gate=std::sync::Arc::new(std::sync::Barrier::new(3));
    let a=s.clone();let id=t.document_id.clone();let g=gate.clone();let retry=std::thread::spawn(move|| {g.wait();a.retry_read(&id)});
    let a=s.clone();let id=t.document_id.clone();let g=gate.clone();let release=std::thread::spawn(move|| {g.wait();a.release(&id)});
    gate.wait();let result=retry.join().unwrap();release.join().unwrap().unwrap();
    if let Ok(ticket)=result {assert!(s.read(&ticket.document_id,&ticket.read_id).is_err());}
    assert!(s.core.inner.lock().unwrap().reads.is_empty());assert!(s.retry_read(&t.document_id).is_err());
    let fixture=Sandbox::new();fixture.file("only.txt",b"fixture");let probe=FileStore::new(fixture.0.join("original")).unwrap();assert!(probe.bound_selected_path().is_err());
}

#[test]
fn desktop_resource_160_different_files_reclaim_maps_and_fd_keep_failed_bytes() {
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "desktop::tests::desktop_resource_160_child",
            "--ignored",
            "--nocapture",
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}
#[test]
#[ignore]
fn desktop_resource_160_child() {
    let b = Sandbox::new();
    let s = b.state();
    let baseline = fs::read_dir("/dev/fd").unwrap().count();
    let mut snapshots = vec![];
    for n in 0..161 {
        let p = b.file(
            &format!("lifetime-{n}.txt"),
            format!("original-{n}\r\n").as_bytes(),
        );
        let t = open(&s, p.clone());
        let (_, rev) = body(&s, &t).unwrap();
        if n % 20 == 0 {
            let text = format!("failed snapshot-{n}");
            let id = format!("lifetime-save-{n}");
            upload(&s, &t, req(&t, &id, &rev, &text, 1), &text);
            fs::write(&p, format!("external-{n}")).unwrap();
            assert!(s.commit(&t.document_id, &id).is_err());
            let stage = cache_artifacts(&b.0.join("cache"))
                .into_iter()
                .find(|p| {
                    p.extension().is_some_and(|e| e == "stage")
                        && fs::read(p).unwrap() == text.as_bytes()
                })
                .unwrap();
            snapshots.push((stage, text.into_bytes()));
        }
        s.release(&t.document_id).unwrap();
        let inner = s.core.inner.lock().unwrap();
        assert!(inner.documents.is_empty());
        assert!(inner.resources.is_empty());
        assert!(inner.requests.is_empty());
        assert!(inner.reads.is_empty());
        drop(inner);
        assert!(s.registered_locator(&t.document_id).is_err());
        assert!(s.retry_read(&t.document_id).is_err());
    }
    for (path, raw) in snapshots {
        assert_eq!(fs::read(path).unwrap(), raw);
    }
    assert!(fs::read_dir("/dev/fd").unwrap().count() <= baseline + 8);
}
#[test]
fn desktop_resource_shared_file_keeps_other_document_save_and_failed_snapshot() {
    let b = Sandbox::new();
    let p = b.file("shared.md", b"base");
    let s = b.state();
    let a = open(&s, p.clone());
    let (_, rev) = body(&s, &a).unwrap();
    let other = open(&s, p.clone());
    body(&s, &other).unwrap();
    let a_doc = s.document(&a.document_id).unwrap();
    let b_doc = s.document(&other.document_id).unwrap();
    assert!(Arc::ptr_eq(&a_doc.resource, &b_doc.resource));
    drop(a_doc);
    drop(b_doc);
    let old = req(&a, "closed-upload", &rev, "closed snapshot", 1);
    upload(&s, &a, old.clone(), "closed snapshot");
    upload(
        &s,
        &other,
        req(&other, "survivor", &rev, "survivor dirty", 2),
        "survivor dirty",
    );
    s.release(&a.document_id).unwrap();
    assert_eq!(s.core.inner.lock().unwrap().resources.len(), 1);
    assert!(s.begin_save(old).is_err());
    assert!(s.chunk(&a.document_id, "closed-upload", 0, "late").is_err());
    let saved = s.commit(&other.document_id, "survivor").unwrap();
    s.ack_save(&other.document_id, "survivor", &saved.revision, 2)
        .unwrap();
    assert_eq!(fs::read(&p).unwrap(), b"survivor dirty");
    assert!(cache_artifacts(&b.0.join("cache"))
        .iter()
        .any(|p| fs::read(p).unwrap() == b"closed snapshot"));
    s.release(&other.document_id).unwrap();
    assert!(s.core.inner.lock().unwrap().resources.is_empty());
}
#[test]
fn desktop_registered_locator_survives_missing_file_but_not_release() {
    let b = Sandbox::new();
    let p = b.file("missing.md", b"loaded buffer");
    let s = b.state();
    let t = open(&s, p.clone());
    let (text, _) = body(&s, &t).unwrap();
    let locator = s.registered_locator(&t.document_id).unwrap();
    fs::remove_file(&p).unwrap();
    assert_eq!(s.registered_locator(&t.document_id).unwrap(), locator);
    assert!(s.selected_path(&t.document_id).is_err());
    assert_eq!(text, "loaded buffer");
    s.release(&t.document_id).unwrap();
    assert!(s.registered_locator(&t.document_id).is_err());
    assert!(s.core.inner.lock().unwrap().resources.is_empty());
}
#[test]
fn desktop_resource_late_cloned_document_cannot_write_new_core_after_release() {
    let b = Sandbox::new();
    let p = b.file("epoch.md", b"base");
    let s = b.state();
    let old = open(&s, p.clone());
    let (_, rev) = body(&s, &old).unwrap();
    let old_resource = s.document(&old.document_id).unwrap().resource;
    let cloned = Arc::new(std::sync::Barrier::new(2));
    let resume = Arc::new(std::sync::Barrier::new(2));
    let first = cloned.clone();
    let second = resume.clone();
    *s.core.before_lifecycle.lock().unwrap() = Some(Box::new(move || {
        first.wait();
        second.wait();
    }));
    let late = s.clone();
    let request = req(&old, "late-old-begin", &rev, "old overwrite", 1);
    let worker = std::thread::spawn(move || late.begin_save(request));
    cloned.wait();
    s.release(&old.document_id).unwrap();
    let fresh = open(&s, p.clone());
    let (_, revision) = body(&s, &fresh).unwrap();
    let resource = s.document(&fresh.document_id).unwrap().resource;
    assert!(!Arc::ptr_eq(&old_resource, &resource));
    upload(
        &s,
        &fresh,
        req(&fresh, "new-core", &revision, "new core snapshot", 1),
        "new core snapshot",
    );
    let done = s.commit(&fresh.document_id, "new-core").unwrap();
    s.ack_save(&fresh.document_id, "new-core", &done.revision, 1)
        .unwrap();
    resume.wait();
    assert_eq!(worker.join().unwrap().unwrap_err().kind, "scope");
    assert_eq!(fs::read(&p).unwrap(), b"new core snapshot");
    assert!(s.core.inner.lock().unwrap().requests.is_empty());
    s.release(&fresh.document_id).unwrap();
}
#[test]
fn desktop_resource_commit_release_thread_race_and_unrelated_io_remain_safe() {
    let b = Sandbox::new();
    let p = b.file("race.txt", b"base");
    let s = b.state();
    let t = open(&s, p.clone());
    let (_, rev) = body(&s, &t).unwrap();
    upload(&s, &t, req(&t, "race-write", &rev, "new", 1), "new");
    let unrelated = open(&s, b.file("independent.txt", b"independent"));
    let old_doc = s.document(&t.document_id).unwrap();
    let hold = old_doc.lifecycle.lock().unwrap();
    let gate = Arc::new(std::sync::Barrier::new(3));
    let a = s.clone();
    let id = t.document_id.clone();
    let g = gate.clone();
    let commit = std::thread::spawn(move || {
        g.wait();
        a.commit(&id, "race-write")
    });
    let a = s.clone();
    let id = t.document_id.clone();
    let g = gate.clone();
    let release = std::thread::spawn(move || {
        g.wait();
        a.release(&id)
    });
    gate.wait();
    let a = s.clone();
    let ticket = unrelated.clone();
    let (send, recv) = std::sync::mpsc::channel();
    let other = std::thread::spawn(move || send.send(body(&a, &ticket).unwrap().0).unwrap());
    assert_eq!(
        recv.recv_timeout(std::time::Duration::from_secs(3))
            .unwrap(),
        "independent"
    );
    other.join().unwrap();
    drop(hold);
    let result = commit.join().unwrap();
    release.join().unwrap().unwrap();
    let bytes = fs::read(&p).unwrap();
    if result.is_ok() {
        assert_eq!(bytes, b"new");
    } else {
        assert_eq!(bytes, b"base");
    }
    assert!(s.commit(&t.document_id, "race-write").is_err());
    s.release(&unrelated.document_id).unwrap();
    assert!(s.core.inner.lock().unwrap().resources.is_empty());
}

#[test]
#[cfg(target_os = "macos")]
fn desktop_resource_mac_case_alias_uses_actual_path_and_shared_commit_ledger() {
    let b = Sandbox::new();
    let p = b.file("MixedCase.md", b"base");
    let alternate = p.with_file_name("mixedcase.md");
    let s = b.state();
    if !alternate.exists() {
        // case-sensitive 볼륨에서는 실제로 다른 두 파일을 합치면 안 돼.
        fs::write(&alternate, b"different").unwrap();
        let a = open(&s, p);
        let other = open(&s, alternate);
        assert_ne!(a.path, other.path);
        assert!(!Arc::ptr_eq(
            &s.document(&a.document_id).unwrap().resource,
            &s.document(&other.document_id).unwrap().resource
        ));
        assert_eq!(body(&s, &a).unwrap().0, "base");
        assert_eq!(body(&s, &other).unwrap().0, "different");
        s.release(&a.document_id).unwrap();
        s.release(&other.document_id).unwrap();
        return;
    }
    let a = open(&s, p.clone());
    let (_, rev) = body(&s, &a).unwrap();
    let other = open(&s, alternate);
    let (_, other_rev) = body(&s, &other).unwrap();
    assert_eq!(rev, other_rev);
    assert_eq!(a.path, other.path);
    assert_eq!(a.name, "MixedCase.md");
    assert!(Arc::ptr_eq(
        &s.document(&a.document_id).unwrap().resource,
        &s.document(&other.document_id).unwrap().resource
    ));
    upload(&s, &a, req(&a, "case-old", &rev, "old", 1), "old");
    upload(&s, &other, req(&other, "case-new", &rev, "new", 2), "new");
    let done = s.commit(&other.document_id, "case-new").unwrap();
    assert_eq!(
        s.commit(&a.document_id, "case-old").unwrap_err().kind,
        "stale"
    );
    assert_eq!(
        s.begin_save(req(&a, "case-old-revision", &rev, "bad", 3))
            .unwrap_err()
            .kind,
        "conflict"
    );
    s.ack_save(&other.document_id, "case-new", &done.revision, 2)
        .unwrap();
    s.release(&a.document_id).unwrap();
    s.release(&other.document_id).unwrap();
    assert!(s.core.inner.lock().unwrap().resources.is_empty());
    assert_eq!(fs::read(p).unwrap(), b"new");
}

#[test]
fn desktop_resource_release_flush_error_preserves_document_locator_and_save_retry() {
    let b = Sandbox::new();
    let p = b.file("flush.md", b"base");
    let s = b.state();
    let t = open(&s, p.clone());
    let (_, rev) = body(&s, &t).unwrap();
    let locator = s.registered_locator(&t.document_id).unwrap();
    upload(
        &s,
        &t,
        req(&t, "release-pending", &rev, "failed close snapshot", 1),
        "failed close snapshot",
    );
    // 실제 취소/FS sync 뒤 오류 전파 경계를 주입해. 실제 OS fsync 장애 재현은 아니야.
    *s.core.release_failure.lock().unwrap() = Some(error("io", "합성 release flush 실패"));
    assert_eq!(s.release(&t.document_id).unwrap_err().kind, "io");
    assert_eq!(s.registered_locator(&t.document_id).unwrap(), locator);
    assert!(s.selected_path(&t.document_id).is_ok());
    assert_eq!(s.core.inner.lock().unwrap().documents.len(), 1);
    assert_eq!(s.core.inner.lock().unwrap().resources.len(), 1);
    assert!(cache_artifacts(&b.0.join("cache"))
        .iter()
        .any(|p| fs::read(p).unwrap() == b"failed close snapshot"));
    upload(
        &s,
        &t,
        req(&t, "release-save-retry", &rev, "retry stays possible", 2),
        "retry stays possible",
    );
    let done = s.commit(&t.document_id, "release-save-retry").unwrap();
    s.ack_save(&t.document_id, "release-save-retry", &done.revision, 2)
        .unwrap();
    assert_eq!(fs::read(&p).unwrap(), b"retry stays possible");
    s.release(&t.document_id).unwrap();
    assert!(s.registered_locator(&t.document_id).is_err());
    assert!(s.core.inner.lock().unwrap().resources.is_empty());
    assert!(s.core.inner.lock().unwrap().requests.is_empty());
}
#[test]
#[cfg(target_os = "macos")]
fn desktop_resource_external_case_only_rename_reuses_registered_key_until_last_close() {
    let b = Sandbox::new();
    let p = b.file("BeforeCase.md", b"base");
    let renamed = p.with_file_name("beforecase.md");
    if !renamed.exists() {
        return;
    }
    let s = b.state();
    let a = open(&s, p.clone());
    let (_, old_revision) = body(&s, &a).unwrap();
    upload(
        &s,
        &a,
        req(&a, "rename-seed", &old_revision, "seed", 2),
        "seed",
    );
    let seeded = s.commit(&a.document_id, "rename-seed").unwrap();
    s.ack_save(&a.document_id, "rename-seed", &seeded.revision, 2)
        .unwrap();
    fs::rename(&p, &renamed).unwrap();
    assert!(s
        .document(&a.document_id)
        .unwrap()
        .state
        .bound_selected_path()
        .is_ok());
    let other = open(&s, renamed.clone());
    let (_, current) = body(&s, &other).unwrap();
    assert_eq!(current, seeded.revision);
    assert_eq!(a.path, other.path);
    assert_eq!(other.name, "BeforeCase.md");
    assert!(Arc::ptr_eq(
        &s.document(&a.document_id).unwrap().resource,
        &s.document(&other.document_id).unwrap().resource
    ));
    assert_eq!(
        s.begin_save(req(&a, "rename-old", &current, "old", 1))
            .unwrap_err()
            .kind,
        "stale"
    );
    assert_eq!(
        s.begin_save(req(&a, "rename-old-revision", &old_revision, "bad", 3))
            .unwrap_err()
            .kind,
        "conflict"
    );
    upload(
        &s,
        &other,
        req(&other, "rename-new", &current, "preserved new buffer", 3),
        "preserved new buffer",
    );
    let blocked = s.commit(&other.document_id, "rename-new").unwrap_err();
    assert_eq!(blocked.kind, "conflict");
    assert!(blocked.message.contains("이름"));
    assert_eq!(fs::read(&renamed).unwrap(), b"seed");
    assert!(cache_artifacts(&b.0.join("cache"))
        .iter()
        .any(|p| fs::read(p).unwrap() == b"preserved new buffer"));
    s.release(&a.document_id).unwrap();
    s.release(&other.document_id).unwrap();
    let fresh = open(&s, renamed.clone());
    assert_eq!(fresh.name, "beforecase.md");
    let (text, revision) = body(&s, &fresh).unwrap();
    assert_eq!(text, "seed");
    upload(
        &s,
        &fresh,
        req(&fresh, "rename-fresh", &revision, "fresh new epoch", 1),
        "fresh new epoch",
    );
    let saved = s.commit(&fresh.document_id, "rename-fresh").unwrap();
    s.ack_save(&fresh.document_id, "rename-fresh", &saved.revision, 1)
        .unwrap();
    s.release(&fresh.document_id).unwrap();
    assert_eq!(fs::read(&renamed).unwrap(), b"fresh new epoch");
}

#[test]
fn second_document_stays_open_and_release_revokes_source() {
    let b = Sandbox::new();
    let source = b.file("source.md", b"[next](target.txt)");
    let target = b.file("target.txt", "연결 대상\r\n".as_bytes());
    let desktop = b.state();
    assert!(desktop.selected_path("not-registered").is_err());
    let ticket = open(&desktop, source);
    body(&desktop, &ticket).unwrap();
    let target_ticket = open(&desktop, target.clone());
    assert_eq!(desktop.selected_path(&target_ticket.document_id).unwrap(), fs::canonicalize(target).unwrap());
    assert_eq!(body(&desktop, &target_ticket).unwrap().0, "연결 대상\r\n");
    desktop.release(&ticket.document_id).unwrap();
    assert!(desktop.selected_path(&ticket.document_id).is_err());
    assert!(desktop.retry_read(&ticket.document_id).is_err());
    assert!(desktop.selected_path(&target_ticket.document_id).is_ok());
}

// macOS seatbelt의 합성 directory read-data 거부야. 실제 Downloads TCC 재현은 아니야.
#[cfg(target_os = "macos")]
#[test]
fn desktop_selected_save_without_parent_read_data_finishes() {
    use std::process::{Command, Stdio};
    let b = Sandbox::new();
    b.file("scoped.md", b"original\n");
    let parent = fs::canonicalize(b.0.join("original")).unwrap();
    let literal = serde_json::to_string(&parent.to_string_lossy()).unwrap();
    let profile = format!("(version 1)(allow default)(deny file-read-data (literal {literal}))");
    let mut child = Command::new("/usr/bin/sandbox-exec")
        .args(["-p", &profile]).arg(std::env::current_exe().unwrap())
        .args(["--exact", "desktop::tests::desktop_selected_parent_scope_child", "--ignored", "--nocapture"])
        .env("NW_TEST_SELECTED_PARENT", &b.0)
        .stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        if child.try_wait().unwrap().is_some() { break; }
        if std::time::Instant::now() >= deadline {
            child.kill().unwrap(); let _ = child.wait();
            panic!("selected Save exceeded synthetic child deadline");
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
}
#[cfg(target_os = "macos")]
#[test]
#[ignore]
fn desktop_selected_parent_scope_child() {
    let root = PathBuf::from(std::env::var_os("NW_TEST_SELECTED_PARENT").unwrap());
    let p = root.join("original/scoped.md");
    // 범위가 실제로 read/list를 막는지 검증해. 이 open은 EPERM으로 즉시 끝나야 해.
    assert_eq!(fs::File::open(root.join("original")).unwrap_err().raw_os_error(), Some(1));
    let s = DesktopState::new(root.join("cache")).unwrap();
    let t = open(&s, p.clone()); let (_, rev) = body(&s, &t).unwrap();
    let snapshot = "# scoped 한글\r\nexact snapshot\n";
    upload(&s, &t, req(&t, "parent-scope", &rev, snapshot, 2), snapshot);
    let saved = s.commit(&t.document_id, "parent-scope").unwrap();
    assert_eq!(saved.saved_buffer_version, 2);
    assert_eq!(fs::read(&p).unwrap(), snapshot.as_bytes());
    assert_eq!(s.commit(&t.document_id, "parent-scope").unwrap(), saved);
    s.ack_save(&t.document_id, "parent-scope", &saved.revision, 2).unwrap();
    assert_eq!(body(&s, &s.retry_read(&t.document_id).unwrap()).unwrap().0, snapshot);
}
